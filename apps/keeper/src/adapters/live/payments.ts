import { ASSOCIATED_TOKEN_PROGRAM_ID, TOKEN_PROGRAM_ID, createAssociatedTokenAccountIdempotentInstruction, createTransferCheckedInstruction } from '@solana/spl-token';
import {
  ComputeBudgetProgram,
  PublicKey,
  TransactionMessage,
  VersionedTransaction,
  type AddressLookupTableAccount,
  type Connection,
  type TransactionInstruction,
} from '@solana/web3.js';
import bs58 from 'bs58';
import { orderlyAccountId } from '../../core/accountid';
import type { Logger } from '../../log';
import { Refused, type Clock, type Payment, type SignedTx } from '../../ports';
import { MINUTE, errMsg } from '../../util';
import { SOLANA, TOKEN_ACCOUNT_BYTES, USDC_DECIMALS, ataOf, parseTokenAccount, simulate, type Simulation, type SolanaNetwork, type TokenBalance } from './solana';
import { depositInstruction, quoteInstruction, readLzRoute, vaultEvents, type DepositParams, type LzRoute } from './vault';

/** What the network charges per signature, in lamports. */
const SIGNATURE_FEE = 5_000n;
/** A plain transfer uses about 6,500 compute units; opening the holder's USDC account first can take 30,000 more. */
const TRANSFER_UNITS = 20_000;
const TRANSFER_WITH_ACCOUNT_UNITS = 80_000;
/** The fee quote runs the same LayerZero code as the deposit, without the transfer. */
const QUOTE_UNITS = 600_000;
/** LayerZero may take up to this much over its quote. Only the fee quoted when the transaction runs is charged. */
const FEE_MARGIN_NUM = 12n;
const FEE_MARGIN_DEN = 10n;
/** A priority fee and a fee quote are good for this long: a rescue must not wait for either twice in a row. */
const SHORT_CACHE_MS = 10_000;
/** The LayerZero accounts and the lookup table change about never. Read again in the background after this long. */
const ROUTE_FRESH_MS = 5 * MINUTE;
/** Past this they are read again before anything is built. */
const ROUTE_MAX_AGE_MS = 30 * MINUTE;
/** The least a priority fee is set to, in micro-lamports per compute unit, unless the cap is lower. */
const PRIORITY_FLOOR = 10_000;

export interface PaymentBuilderOptions {
  network: SolanaNetwork;
  /** Our id at Orderly. */
  brokerId: string;
  conn: Connection;
  /** The payout wallet. */
  payer: PublicKey;
  /**
   * Signs with the payout wallet's key. Null only for a rehearsal (the smoke
   * check): the transaction is then simulated with signature checks off and
   * nothing that could be sent is handed back.
   */
  sign: ((tx: VersionedTransaction) => void) | null;
  /** SOL the payout wallet must be left with, in lamports. */
  feeReserveLamports: bigint;
  /** The most the priority fee may be, in micro-lamports per compute unit. */
  priorityFeeCap: number;
  clock: Clock;
  log: Logger;
}

/** What a build found out, for the log and the smoke check. */
export interface BuildReport {
  kind: Payment['kind'];
  /** Compute units the simulation used, and the limit set. */
  unitsUsed: number;
  unitLimit: number;
  /** Micro-lamports per compute unit. */
  priorityFee: number;
  /** The most the payment can cost the payout wallet in SOL, lamports. */
  feeCeilingLamports: bigint;
  /** What the simulation took from the payout wallet. */
  usdcOutMicro: bigint;
  solOutLamports: bigint;
  /** LayerZero's quote for a deposit, lamports. */
  quotedFeeLamports: bigint | null;
  /** True when a refund opens the holder's USDC account. */
  opensAccount: boolean;
  accounts: number;
  bytes: number;
  slot: number;
}

interface Cached<T> {
  at: number;
  value: T;
}

interface Route {
  route: LzRoute;
  table: AddressLookupTableAccount;
}

/**
 * Builds the two transactions that move the pool's money, and proves each one
 * before it is signed off: it is simulated exactly as signed, and handed back
 * only if the simulation succeeded AND did exactly what was asked. The payout
 * wallet's USDC must go down by the amount to the unit, its SOL by no more
 * than the fees worked out beforehand, and nothing else it owns may change.
 * Anything else is a `Refused`: nothing was handed back, so nothing can be sent.
 *
 * The builder never sends and never retries. The sender owns both.
 */
export class PaymentBuilder {
  private readonly opts: PaymentBuilderOptions;
  private readonly usdcMint: PublicKey;
  private readonly payerUsdc: PublicKey;
  private routeCache: Cached<Route> | null = null;
  private routeInFlight: Promise<Route> | null = null;
  private quoteCache: Cached<bigint> | null = null;
  private readonly feeCache = new Map<string, Cached<number>>();
  private accountRent: bigint | null = null;

  constructor(opts: PaymentBuilderOptions) {
    this.opts = opts;
    this.usdcMint = new PublicKey(SOLANA[opts.network].usdcMint);
    this.payerUsdc = ataOf(opts.payer, this.usdcMint);
  }

  /** The hook the live signer calls. */
  readonly build = async (payment: Payment): Promise<SignedTx> => {
    if (!this.opts.sign) throw new Refused('this builder has no key: it can only rehearse');
    const { tx, lastValidHeight, report } = await this.prepare(payment);
    const first = tx.signatures[0];
    if (!first || first.every((b) => b === 0)) throw new Refused('the transaction was not signed');
    this.opts.log.info('payment built and simulated', {
      kind: report.kind,
      units: report.unitsUsed,
      priorityFee: report.priorityFee,
      feeCeilingSol: Number(report.feeCeilingLamports) / 1e9,
      bytes: report.bytes,
    });
    return { sig: bs58.encode(first), raw: Buffer.from(tx.serialize()).toString('base64'), lastValidHeight };
  };

  /** Builds and simulates without a key, signature checks off. Returns what the simulation showed; nothing that could be sent. */
  async rehearse(payment: Payment): Promise<BuildReport> {
    if (this.opts.sign) throw new Error('rehearse is for a builder without a key');
    return (await this.prepare(payment)).report;
  }

  /** Reads the LayerZero accounts and the lookup table ahead of time, so the first rescue does not wait for them. */
  async warm(): Promise<void> {
    await this.route();
  }

  /* --------------------------------- the build -------------------------------- */

  private async prepare(payment: Payment): Promise<{ tx: VersionedTransaction; lastValidHeight: number; report: BuildReport }> {
    const { conn, payer, network } = this.opts;
    if (!Number.isSafeInteger(payment.amountMicro) || payment.amountMicro <= 0) throw new Refused('bad amount');
    let owner: PublicKey;
    try {
      owner = new PublicKey(payment.owner);
    } catch {
      throw new Refused(`destination is not a Solana address: ${payment.owner}`);
    }
    if (owner.equals(payer)) throw new Refused('destination is the payout wallet');
    const amount = BigInt(payment.amountMicro);

    let destination: PublicKey;
    if (payment.kind === 'margin') {
      // Checked again where the bytes are made: the account credited must be the one this wallet has under our broker.
      if (payment.accountId !== orderlyAccountId(payment.owner, this.opts.brokerId)) throw new Refused("the venue account is not the destination's own");
      destination = new PublicKey(SOLANA[network].vaultUsdc);
    } else {
      // A USDC account can be opened for a wallet, not for an address that only a program controls: the
      // money would sit where its owner's program may have no way to move it.
      if (!PublicKey.isOnCurve(owner.toBytes())) {
        throw new Refused(`${payment.owner} is not an ordinary wallet (the address belongs to a program), so a refund cannot be sent to it: the holder must name a wallet`);
      }
      destination = ataOf(owner, this.usdcMint);
    }

    // Everything that needs the network, asked at once: a rescue has no time for one after another.
    const [blockhash, priorityFee, pre, routeAndQuote, rent] = await Promise.all([
      conn.getLatestBlockhash('finalized'),
      this.priorityFee(payment.kind, destination),
      conn.getMultipleAccountsInfoAndContext([payer, this.payerUsdc, destination], 'confirmed'),
      payment.kind === 'margin' ? this.routeAndQuote(this.paramsOf(payment, owner, amount)) : Promise.resolve(null),
      payment.kind === 'transfer' ? this.rentOfTokenAccount() : Promise.resolve(0n),
    ]);
    const [payerInfo, payerUsdcInfo, destInfo] = pre.value;
    if (!payerInfo) throw new Refused('the payout wallet has no SOL');
    const usdcBefore = payerUsdcInfo && payerUsdcInfo.owner.equals(TOKEN_PROGRAM_ID) ? parseTokenAccount(payerUsdcInfo.data) : null;
    if (!usdcBefore || usdcBefore.mint !== this.usdcMint.toBase58() || usdcBefore.owner !== payer.toBase58()) throw new Refused('the payout wallet has no USDC account');
    if (usdcBefore.amount < amount) throw new Refused('the payout wallet holds less USDC than this payment');

    const instructions: TransactionInstruction[] = [];
    let unitLimit: number;
    let extraLamports: bigint;
    let opensAccount = false;
    let tables: AddressLookupTableAccount[] = [];
    let quoted: bigint | null = null;
    if (payment.kind === 'margin') {
      if (!routeAndQuote) throw new Refused('no route for the deposit');
      quoted = routeAndQuote.quote;
      const nativeFee = (quoted * FEE_MARGIN_NUM) / FEE_MARGIN_DEN;
      unitLimit = SOLANA[network].depositComputeUnits;
      extraLamports = nativeFee;
      tables = [routeAndQuote.table];
      instructions.push(depositInstruction(network, payer, this.paramsOf(payment, owner, amount), nativeFee, routeAndQuote.route));
    } else {
      // Missing, or there but not a token account yet: anybody can send a little SOL to the address a wallet's
      // USDC account will have, and that must not make the wallet impossible to pay. The opening instruction
      // takes over such an address just as it makes a new one.
      opensAccount = !destInfo || !destInfo.owner.equals(TOKEN_PROGRAM_ID);
      unitLimit = opensAccount ? TRANSFER_WITH_ACCOUNT_UNITS : TRANSFER_UNITS;
      // Opening the holder's USDC account costs its rent, paid by the payout wallet.
      extraLamports = opensAccount ? rent : 0n;
      instructions.push(...transferInstructions(payer, owner, this.usdcMint, amount, opensAccount));
    }
    instructions.unshift(...budgetInstructions(unitLimit, priorityFee));

    // The most this payment can take from the wallet's SOL: the network's fee, the priority fee on every
    // unit allowed, and whatever the instructions themselves may spend (LayerZero's fee, or the rent).
    const txFee = SIGNATURE_FEE + (BigInt(unitLimit) * BigInt(priorityFee) + 999_999n) / 1_000_000n;
    const feeCeiling = txFee + extraLamports;
    const solBefore = BigInt(payerInfo.lamports);
    if (solBefore - feeCeiling < this.opts.feeReserveLamports) {
      throw new Refused(`the payout wallet would be left with less SOL than its reserve (it holds ${Number(solBefore) / 1e9} SOL; this payment may cost ${Number(feeCeiling) / 1e9})`);
    }

    const message = new TransactionMessage({ payerKey: payer, recentBlockhash: blockhash.blockhash, instructions }).compileToV0Message(tables);
    if (message.header.numRequiredSignatures !== 1) throw new Refused('the transaction asks for a signature other than the payout wallet');
    const tx = new VersionedTransaction(message);
    this.opts.sign?.(tx);

    // Every account the transaction may write to is looked at after the simulation: whatever changes, changes there.
    const keys = message.getAccountKeys({ addressLookupTableAccounts: tables });
    const addresses: string[] = [];
    const writable: string[] = [];
    for (let i = 0; i < keys.length; i++) {
      const key = keys.get(i);
      if (!key) throw new Refused('the transaction names an account that could not be resolved');
      addresses.push(key.toBase58());
      if (message.isAccountWritable(i)) writable.push(key.toBase58());
    }
    let sim: Simulation;
    try {
      // With a key: exactly as it will be sent, signature and blockhash included.
      sim = await simulate(conn, tx, { sigVerify: this.opts.sign !== null, replaceRecentBlockhash: false, minContextSlot: pre.context.slot, accounts: writable });
    } catch (e) {
      throw new Refused(`the simulation could not be run: ${errMsg(e)}`);
    }
    if (sim.err) {
      // A deposit that fails may have been built on LayerZero accounts that have since changed: read them again next time.
      if (payment.kind === 'margin') this.forgetRoute();
      throw new Refused(`the simulation failed: ${JSON.stringify(sim.err)}${hintFrom(sim.logs)}`);
    }

    const me = payer.toBase58();
    const usdc = this.usdcMint.toBase58();
    const myUsdc = this.payerUsdc.toBase58();
    const dest = destination.toBase58();
    let usdcOut: bigint;
    let solOut: bigint;
    let solAfter: bigint;
    /** How much the destination's USDC went up. */
    let destIn: bigint;
    let destOwner: string | null;
    const bal = sim.balances && sim.balances.pre.length === addresses.length ? sim.balances : null;
    if (bal) {
      // The node's own before and after, from one run on one state.
      const at = (list: TokenBalance[], address: string): TokenBalance | undefined => {
        const i = addresses.indexOf(address);
        return list.find((b) => b.accountIndex === i);
      };
      const before = at(bal.preToken, myUsdc);
      const after = at(bal.postToken, myUsdc);
      if (!before || !after || after.mint !== usdc || after.owner !== me) throw new Refused("the simulation did not show the payout wallet's USDC account");
      usdcOut = before.amount - after.amount;
      solOut = (bal.pre[0] ?? 0n) - (bal.post[0] ?? 0n);
      solAfter = bal.post[0] ?? 0n;
      const mine = addresses.indexOf(myUsdc);
      for (const b of [...bal.preToken, ...bal.postToken]) {
        if (b.owner !== me || b.accountIndex === mine) continue;
        const was = bal.preToken.find((x) => x.accountIndex === b.accountIndex);
        const is = bal.postToken.find((x) => x.accountIndex === b.accountIndex);
        if (!was || !is || was.amount !== is.amount || is.owner !== me) throw new Refused('the transaction changes another token account of the payout wallet');
      }
      const destAfter = at(bal.postToken, dest);
      destIn = (destAfter?.amount ?? 0n) - (at(bal.preToken, dest)?.amount ?? 0n);
      destOwner = destAfter && destAfter.mint === usdc ? destAfter.owner : null;
    } else {
      // An older node: the wallet as it was read a moment before, against the wallet as the simulation left it.
      const after = new Map<string, { lamports: bigint; owner: string; data: Buffer }>();
      sim.accounts.forEach((acc, i) => {
        const address = writable[i];
        if (address && acc) after.set(address, acc);
      });
      const payerAfter = after.get(me);
      const usdcAfterRaw = after.get(myUsdc);
      const usdcAfter = usdcAfterRaw && usdcAfterRaw.owner === TOKEN_PROGRAM_ID.toBase58() ? parseTokenAccount(usdcAfterRaw.data) : null;
      if (!payerAfter || !usdcAfter || usdcAfter.owner !== me) throw new Refused('the simulation did not show the payout wallet afterwards');
      usdcOut = usdcBefore.amount - usdcAfter.amount;
      solOut = solBefore - payerAfter.lamports;
      solAfter = payerAfter.lamports;
      for (const [address, acc] of after) {
        if (address === myUsdc || acc.owner !== TOKEN_PROGRAM_ID.toBase58() || acc.data.length !== TOKEN_ACCOUNT_BYTES) continue;
        if (parseTokenAccount(acc.data)?.owner === me) throw new Refused('the transaction touches another token account of the payout wallet');
      }
      const destBefore = destInfo && destInfo.owner.equals(TOKEN_PROGRAM_ID) ? (parseTokenAccount(destInfo.data)?.amount ?? 0n) : 0n;
      const destAfterRaw = after.get(dest);
      const destAfter = destAfterRaw && destAfterRaw.owner === TOKEN_PROGRAM_ID.toBase58() ? parseTokenAccount(destAfterRaw.data) : null;
      destIn = (destAfter?.amount ?? 0n) - destBefore;
      destOwner = destAfter && destAfter.mint === usdc ? destAfter.owner : null;
    }

    if (usdcOut !== amount) throw new Refused(`the simulation moved ${usdcOut} micro USDC out of the payout wallet, not the ${amount} asked for`);
    if (solOut < 0n || solOut > feeCeiling) throw new Refused(`the simulation took ${solOut} lamports from the payout wallet, more than the ${feeCeiling} allowed for`);
    if (solAfter < this.opts.feeReserveLamports) throw new Refused('the payout wallet would be left with less SOL than its reserve');
    // Where the money went: all of it, into the one account it was meant for.
    const wantOwner = payment.kind === 'margin' ? SOLANA[network].vaultAuthority : payment.owner;
    if (destOwner !== wantOwner || destIn !== amount) {
      // Only a node too old to report balances can be off here through no fault of the transaction: someone else paid in meanwhile.
      if (bal || destOwner !== wantOwner || destIn < amount) throw new Refused(payment.kind === 'margin' ? "the simulation did not put the amount into the venue's vault" : "the simulation did not put the amount into the holder's own USDC account");
    }
    if (payment.kind === 'margin') {
      // The vault says in its own words whom it credited: it must be this holder's account, this wallet, this amount.
      const events = vaultEvents(network, sim.logs).deposited;
      const ev = events.length === 1 ? events[0] : undefined;
      if (!ev || ev.accountId !== payment.accountId || ev.user !== payment.owner || ev.amountMicro !== amount) {
        throw new Refused('the simulated deposit did not credit exactly this account with exactly this amount');
      }
    }

    const report: BuildReport = {
      kind: payment.kind,
      unitsUsed: sim.unitsConsumed,
      unitLimit,
      priorityFee,
      feeCeilingLamports: feeCeiling,
      usdcOutMicro: usdcOut,
      solOutLamports: solOut,
      quotedFeeLamports: quoted,
      opensAccount,
      accounts: addresses.length,
      bytes: tx.serialize().length,
      slot: sim.slot,
    };
    return { tx, lastValidHeight: blockhash.lastValidBlockHeight, report };
  }

  private paramsOf(payment: Payment & { kind: 'margin' }, owner: PublicKey, amount: bigint): DepositParams {
    return { accountId: payment.accountId, brokerId: this.opts.brokerId, user: owner, amountMicro: amount };
  }

  /* ------------------------------ what is kept ------------------------------ */

  private forgetRoute(): void {
    this.routeCache = null;
    this.quoteCache = null;
  }

  private async route(): Promise<Route> {
    const now = this.opts.clock.now();
    const hit = this.routeCache;
    if (hit && now - hit.at < ROUTE_MAX_AGE_MS) {
      // Getting on: read again behind the scenes, and use what is in hand meanwhile.
      if (now - hit.at >= ROUTE_FRESH_MS) void this.loadRoute().catch((e: unknown) => this.opts.log.warn('could not re-read the LayerZero accounts', { error: errMsg(e) }));
      return hit.value;
    }
    return this.loadRoute();
  }

  private loadRoute(): Promise<Route> {
    if (this.routeInFlight) return this.routeInFlight;
    const { conn, network } = this.opts;
    this.routeInFlight = (async () => {
      const [route, table] = await Promise.all([readLzRoute(conn, network), conn.getAddressLookupTable(new PublicKey(SOLANA[network].lookupTable), { commitment: 'finalized' })]);
      if (!table.value) throw new Error("Orderly's lookup table was not found");
      const value = { route, table: table.value };
      this.routeCache = { at: this.opts.clock.now(), value };
      return value;
    })().finally(() => {
      this.routeInFlight = null;
    });
    return this.routeInFlight;
  }

  /** The route, and LayerZero's fee for a deposit along it, quoted by simulating the vault's own quote instruction. */
  private async routeAndQuote(p: DepositParams): Promise<Route & { quote: bigint }> {
    const r = await this.route();
    const now = this.opts.clock.now();
    if (this.quoteCache && now - this.quoteCache.at < SHORT_CACHE_MS) return { ...r, quote: this.quoteCache.value };
    const { conn, payer, network } = this.opts;
    const message = new TransactionMessage({
      payerKey: payer,
      // Any value: the node puts a current one in for the simulation.
      recentBlockhash: PublicKey.default.toBase58(),
      instructions: [ComputeBudgetProgram.setComputeUnitLimit({ units: QUOTE_UNITS }), quoteInstruction(network, p, r.route)],
    }).compileToV0Message([r.table]);
    let sim: Simulation;
    try {
      sim = await simulate(conn, new VersionedTransaction(message), { sigVerify: false, replaceRecentBlockhash: true });
    } catch (e) {
      throw new Refused(`LayerZero's fee could not be quoted: ${errMsg(e)}`);
    }
    if (sim.err) {
      this.forgetRoute();
      throw new Refused(`LayerZero's fee quote failed: ${JSON.stringify(sim.err)}${hintFrom(sim.logs)}`);
    }
    const quote = returnedFee(sim.returnData, sim.logs, SOLANA[network].vaultProgram);
    if (quote === null || quote <= 0n) throw new Refused("LayerZero's fee quote could not be read");
    this.quoteCache = { at: now, value: quote };
    return { ...r, quote };
  }

  /**
   * What others have lately paid per compute unit to get a transaction that
   * writes to the same account into a block: the upper quarter of the last 150
   * slots, never under the floor and never over the cap. When the question
   * cannot be answered a rescue pays the cap (it has no time to be cheap) and
   * a refund the floor.
   */
  private async priorityFee(kind: Payment['kind'], account: PublicKey): Promise<number> {
    const cap = Math.max(0, Math.floor(this.opts.priorityFeeCap));
    const floor = Math.min(cap, PRIORITY_FLOOR);
    const now = this.opts.clock.now();
    const hit = this.feeCache.get(kind);
    if (hit && now - hit.at < SHORT_CACHE_MS) return hit.value;
    let fee: number;
    try {
      const recent = await this.opts.conn.getRecentPrioritizationFees(kind === 'margin' ? { lockedWritableAccounts: [account] } : undefined);
      fee = priorityFeeFrom(recent, cap);
    } catch (e) {
      fee = hit?.value ?? (kind === 'margin' ? cap : floor);
      this.opts.log.warn('recent priority fees could not be read', { using: fee, error: errMsg(e) });
    }
    this.feeCache.set(kind, { at: now, value: fee });
    return fee;
  }

  private async rentOfTokenAccount(): Promise<bigint> {
    if (this.accountRent === null) this.accountRent = BigInt(await this.opts.conn.getMinimumBalanceForRentExemption(TOKEN_ACCOUNT_BYTES, 'finalized'));
    return this.accountRent;
  }
}

/**
 * The priority fee to pay, from what the node says others paid lately: the
 * upper quarter, never under the floor and never over the cap. Shared with
 * the fee collector, which prices its own transactions the same way.
 */
export function priorityFeeFrom(recent: readonly { prioritizationFee: number }[], cap: number): number {
  const top = Math.max(0, Math.floor(cap));
  const floor = Math.min(top, PRIORITY_FLOOR);
  const sorted = recent.map((r) => r.prioritizationFee).sort((a, b) => a - b);
  const p75 = sorted.length > 0 ? (sorted[Math.min(sorted.length - 1, Math.floor(sorted.length * 0.75))] ?? 0) : 0;
  return Math.min(top, Math.max(floor, Math.ceil(p75)));
}

/** What the network charges per signature, in lamports. */
export const SIGNATURE_FEE_LAMPORTS = SIGNATURE_FEE;

/** The most a transaction with one signature can pay in fees: the signature, and the priority fee on every unit it is allowed. */
export function feeCeilingOf(unitLimit: number, priorityFee: number): bigint {
  return SIGNATURE_FEE + (BigInt(unitLimit) * BigInt(priorityFee) + 999_999n) / 1_000_000n;
}

/** The two instructions every payment starts with: the most compute it may use, and what it pays per unit to be let in. */
export function budgetInstructions(unitLimit: number, priorityFee: number): TransactionInstruction[] {
  return [ComputeBudgetProgram.setComputeUnitLimit({ units: unitLimit }), ComputeBudgetProgram.setComputeUnitPrice({ microLamports: priorityFee })];
}

/**
 * A refund: USDC from the payer's own USDC account to the holder's.
 * `TransferChecked` names the mint and its decimals, so the token program
 * itself refuses anything that is not USDC. When the holder has no USDC
 * account yet it is opened first, by the instruction that does nothing if the
 * account turns out to exist after all.
 */
export function transferInstructions(payer: PublicKey, owner: PublicKey, mint: PublicKey, amount: bigint, opensAccount: boolean): TransactionInstruction[] {
  const from = ataOf(payer, mint);
  const to = ataOf(owner, mint);
  return [
    ...(opensAccount ? [createAssociatedTokenAccountIdempotentInstruction(payer, to, owner, mint, TOKEN_PROGRAM_ID, ASSOCIATED_TOKEN_PROGRAM_ID)] : []),
    createTransferCheckedInstruction(from, mint, to, payer, amount, USDC_DECIMALS, [], TOKEN_PROGRAM_ID),
  ];
}

/** The first u64 of what the vault's quote instruction returned: LayerZero's fee in lamports. */
function returnedFee(returnData: { programId: string; data: Buffer } | null, logs: readonly string[], vaultProgram: string): bigint | null {
  let bytes: Buffer | null = returnData && returnData.programId === vaultProgram ? returnData.data : null;
  if (!bytes) {
    const prefix = `Program return: ${vaultProgram} `;
    const line = logs.find((l) => l.startsWith(prefix));
    if (line) bytes = Buffer.from(line.slice(prefix.length), 'base64');
  }
  return bytes && bytes.length >= 8 ? bytes.readBigUInt64LE(0) : null;
}

/** The lines of a failed simulation's log that say why, shortened. */
function hintFrom(logs: readonly string[]): string {
  const lines = logs.filter((l) => /AnchorError|Error Code|Error Message|failed|insufficient|exceeded/i.test(l)).slice(-3);
  return lines.length > 0 ? ` (${lines.join(' | ').slice(0, 400)})` : '';
}
