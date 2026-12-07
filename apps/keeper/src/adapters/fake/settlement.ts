import type { Clock, Payment, Settlement, SignedTx, TxOutcome, UsdcMove } from '../../ports';

/** A signed pretend transaction, as the fake signer packs it into `raw`. */
export interface FakeTx {
  sig: string;
  /** The wallet that pays: the payout wallet. */
  payer: string;
  payment: Payment;
  lastValidHeight: number;
}

/** Packs a pretend transaction the way the fake chain reads it back. */
export const encodeFakeTx = (tx: FakeTx): string => Buffer.from(JSON.stringify(tx), 'utf8').toString('base64');

export function decodeFakeTx(raw: string): FakeTx {
  const tx = JSON.parse(Buffer.from(raw, 'base64').toString('utf8')) as FakeTx;
  if (typeof tx.sig !== 'string' || typeof tx.payer !== 'string' || typeof tx.lastValidHeight !== 'number') throw new Error('not a transaction');
  return tx;
}

/**
 * What goes wrong with the next broadcast:
 *  - "lost": the node takes the bytes and they go nowhere. Sending them again works.
 *  - "throw-lost": as "lost", but the call fails with an error.
 *  - "throw-landed": the call fails with an error, and the transaction lands all the same.
 *  - "late": it sits in the mempool and lands only when the test mines it (`mine` or `advance`).
 *  - "never": it never lands, however often it is sent, and expires.
 *  - "fail": it lands in a block and fails there, so nothing moves.
 */
export type SettlementFault = 'lost' | 'throw-lost' | 'throw-landed' | 'late' | 'never' | 'fail';

export interface LandedTx extends FakeTx {
  ok: boolean;
  slot: number;
  time: number;
  /** For a deposit into the venue that succeeded: the number the venue's vault gave it. Null otherwise. */
  nonce: string | null;
}

/** Lamports a pretend transaction costs. A deposit into the venue also pays for the message that carries it across. */
export const FAKE_FEE_LAMPORTS = { transfer: 5_000n, margin: 18_000_000n } as const;

/** How many blocks a pretend transaction stays valid for, as on Solana. */
export const FAKE_VALID_BLOCKS = 150;

type ReadMethod = 'outcome' | 'usdcBalance' | 'usdcMoves' | 'feeBalance' | 'venueWithdrawals' | 'depositNonce';

/**
 * An in-memory Solana, as far as the keeper sees it: a block height that
 * moves when the test says so, a mempool, transactions that land, fail or
 * expire, each wallet's USDC with the history of what changed it, and SOL
 * for fees. Nothing here signs: a transaction is whatever the fake signer
 * packed into the bytes.
 */
export class FakeSettlement implements Settlement {
  /** Block height: what a transaction's validity is measured against. */
  height = 1_000;
  /** Slot: what reads are stamped with. Never goes back. */
  slot = 5_000;
  /** Applied to the next broadcasts, one each. */
  readonly faults: SettlementFault[] = [];
  /** Every `broadcast` call, in order, whatever became of it. */
  readonly broadcasts: string[] = [];
  /** Every transaction that is in a block, in order. */
  readonly landed: LandedTx[] = [];
  /** Set to make every read fail, as an RPC node that is down would. */
  down = false;
  /** While true a deposit's nonce cannot be read yet, as with a node that has not caught up with the block. */
  hideNonces = false;
  /** Called when a payment lands and succeeds. The fake venue hooks in here to see deposits. */
  onLanded: ((tx: LandedTx) => void) | null = null;
  /** Called at the start of every read, so a test can make something happen between two of them. */
  onRead: ((method: ReadMethod, owner: string | null) => void) | null = null;

  private readonly clock: Clock;
  private readonly usdc = new Map<string, number>();
  private readonly history = new Map<string, UsdcMove[]>();
  private readonly lamports = new Map<string, bigint>();
  private readonly mempool = new Map<string, FakeTx>();
  private readonly doomed = new Set<string>();
  private readonly failing = new Set<string>();
  private readonly staleBalance = new Map<string, { micro: number; slot: number }>();
  private readonly withdrawals: { owner: string; sig: string; time: number; micro: number }[] = [];
  private failures: { method: ReadMethod; error: Error }[] = [];
  private counter = 0;
  private vaultNonce = 0;
  private readonly salt: string;

  /**
   * `salt` goes into every signature this chain makes up. The demo passes one
   * per run, because its database outlives the process and a signature must
   * never repeat an earlier run's.
   */
  constructor(clock: Clock, opts: { salt?: string } = {}) {
    this.clock = clock;
    this.salt = opts.salt ?? '';
  }

  /* ------------------------------ test controls ----------------------------- */

  /** Moves the chain on by `blocks`, landing whatever is waiting and still valid. */
  advance(blocks = 1): void {
    for (let i = 0; i < blocks; i++) {
      this.height++;
      this.slot++;
    }
    this.mine();
  }

  /** Lands every transaction waiting in the mempool that has not expired. */
  mine(): void {
    for (const tx of [...this.mempool.values()]) {
      this.mempool.delete(tx.sig);
      if (this.doomed.has(tx.sig)) continue;
      if (this.height > tx.lastValidHeight) continue;
      this.land(tx);
    }
  }

  /** Makes the next call of a read fail once. */
  failNext(method: ReadMethod, error: Error = new Error('rpc unavailable')): void {
    this.failures.push({ method, error });
  }

  /** USDC arrives in a wallet from outside: fees collected, or the owner topping up. Returns the signature. */
  credit(owner: string, micro: number): string {
    if (!Number.isInteger(micro) || micro <= 0) throw new Error(`bad credit: ${micro}`);
    const sig = this.newSig('in');
    this.move(owner, micro, sig, ++this.slot);
    return sig;
  }

  /** USDC leaves a wallet by a transaction that is not one of the keeper's. Returns the signature. */
  debit(owner: string, micro: number): string {
    if (!Number.isInteger(micro) || micro <= 0) throw new Error(`bad debit: ${micro}`);
    if (this.balanceOf(owner) < micro) throw new Error('insufficient funds');
    const sig = this.newSig('out');
    this.move(owner, -micro, sig, ++this.slot);
    return sig;
  }

  /** A transaction that touched the wallet's USDC account and moved nothing. It is in the history all the same. */
  touch(owner: string): string {
    const sig = this.newSig('nil');
    this.move(owner, 0, sig, ++this.slot);
    return sig;
  }

  /**
   * Changes a wallet's USDC with nothing in its history to show for it. The
   * real chain cannot do this; a node whose history has a gap reports exactly
   * this, and so would a mistake in the books.
   */
  changeWithoutTrace(owner: string, deltaMicro: number): void {
    if (!Number.isInteger(deltaMicro)) throw new Error(`bad change: ${deltaMicro}`);
    this.usdc.set(owner, this.balanceOf(owner) + deltaMicro);
    this.slot++;
  }

  /** A wallet's USDC right now, in micro. */
  balanceOf(owner: string): number {
    return this.usdc.get(owner) ?? 0;
  }

  setFeeBalance(owner: string, lamports: bigint): void {
    this.lamports.set(owner, lamports);
  }

  /** Makes the next balance read of a wallet answer from the past, as a node that lags behind would. */
  answerStaleBalance(owner: string, micro: number, slot: number): void {
    this.staleBalance.set(owner, { micro, slot });
  }

  /** Records that the venue paid USDC out to a wallet (a withdrawal from its account there). */
  pushVenueWithdrawal(owner: string, micro: number, time = this.clock.now()): string {
    const sig = this.credit(owner, micro);
    this.withdrawals.push({ owner, sig, time, micro });
    return sig;
  }

  /** Whether a signature is waiting in the mempool. */
  isWaiting(sig: string): boolean {
    return this.mempool.has(sig);
  }

  /** How many times each signature landed. A transaction can land at most once, so every count must be 1. */
  landedCounts(): Map<string, number> {
    const counts = new Map<string, number>();
    for (const tx of this.landed) counts.set(tx.sig, (counts.get(tx.sig) ?? 0) + 1);
    return counts;
  }

  /* ---------------------------------- port ---------------------------------- */

  async broadcast(raw: string): Promise<void> {
    this.broadcasts.push(raw);
    const tx = decodeFakeTx(raw);
    // Bytes the chain already has, in a block or in the mempool, change nothing.
    if (this.landed.some((l) => l.sig === tx.sig) || this.mempool.has(tx.sig)) return;
    if (this.height > tx.lastValidHeight) throw new Error('Blockhash not found');
    if (this.doomed.has(tx.sig)) return;

    const fault = this.faults.shift();
    if (fault === 'lost') return;
    if (fault === 'throw-lost') throw new Error('socket hang up');
    if (fault === 'never') {
      this.doomed.add(tx.sig);
      return;
    }
    if (fault === 'late') {
      this.mempool.set(tx.sig, tx);
      return;
    }
    if (fault === 'fail') this.failing.add(tx.sig);
    this.land(tx);
    if (fault === 'throw-landed') throw new Error('socket hang up');
  }

  async outcome(tx: Pick<SignedTx, 'sig' | 'lastValidHeight'>): Promise<TxOutcome> {
    this.read('outcome', null);
    const hit = this.landed.find((l) => l.sig === tx.sig);
    if (hit) return { state: 'landed', ok: hit.ok, slot: hit.slot };
    if (this.height > tx.lastValidHeight) {
      this.mempool.delete(tx.sig);
      return { state: 'expired' };
    }
    return { state: 'pending' };
  }

  async usdcBalance(owner: string): Promise<{ micro: number; slot: number }> {
    this.read('usdcBalance', owner);
    const stale = this.staleBalance.get(owner);
    if (stale) {
      this.staleBalance.delete(owner);
      return stale;
    }
    return { micro: this.balanceOf(owner), slot: this.slot };
  }

  async usdcMoves(owner: string, afterSig: string | null): Promise<UsdcMove[]> {
    this.read('usdcMoves', owner);
    const all = this.history.get(owner) ?? [];
    if (afterSig === null) return all.map((m) => ({ ...m }));
    const at = all.findIndex((m) => m.sig === afterSig);
    // A cursor the chain does not know is no reason to skip anything: everything is returned.
    return all.slice(at + 1).map((m) => ({ ...m }));
  }

  async feeBalance(owner: string): Promise<bigint> {
    this.read('feeBalance', owner);
    return this.lamports.get(owner) ?? 0n;
  }

  async venueWithdrawals(owner: string, sinceMs: number): Promise<{ sig: string; time: number; micro: number }[]> {
    this.read('venueWithdrawals', owner);
    return this.withdrawals.filter((x) => x.owner === owner && x.time >= sinceMs).map(({ sig, time, micro }) => ({ sig, time, micro }));
  }

  async depositNonce(sig: string): Promise<string | null> {
    this.read('depositNonce', null);
    if (this.hideNonces) return null;
    return this.landed.find((l) => l.sig === sig)?.nonce ?? null;
  }

  /* -------------------------------- internals ------------------------------- */

  private read(method: ReadMethod, owner: string | null): void {
    this.onRead?.(method, owner);
    if (this.down) throw new Error('rpc unavailable');
    const i = this.failures.findIndex((f) => f.method === method);
    if (i < 0) return;
    const [hit] = this.failures.splice(i, 1);
    if (hit) throw hit.error;
  }

  private newSig(tag: string): string {
    return `fake${tag}${this.salt}${(++this.counter).toString().padStart(6, '0')}`;
  }

  private move(owner: string, deltaMicro: number, sig: string, slot: number): void {
    this.usdc.set(owner, this.balanceOf(owner) + deltaMicro);
    const list = this.history.get(owner) ?? [];
    list.push({ sig, slot, time: this.clock.now(), deltaMicro });
    this.history.set(owner, list);
  }

  /** Puts a transaction in a block. It fails there, moving nothing, if it was marked to or the payer cannot cover it. */
  private land(tx: FakeTx): void {
    const amount = tx.payment.amountMicro;
    const ok = !this.failing.has(tx.sig) && this.balanceOf(tx.payer) >= amount;
    const fee = FAKE_FEE_LAMPORTS[tx.payment.kind];
    const sol = this.lamports.get(tx.payer);
    if (sol !== undefined) this.lamports.set(tx.payer, sol > fee ? sol - fee : 0n);
    const slot = ++this.slot;
    if (ok) {
      this.move(tx.payer, -amount, tx.sig, slot);
      // A refund reaches the holder's wallet at once. A rescue goes into the venue's vault: the venue credits it later.
      if (tx.payment.kind === 'transfer') this.move(tx.payment.owner, amount, tx.sig, slot);
    }
    // The vault numbers the deposits it takes, one after the other.
    const nonce = ok && tx.payment.kind === 'margin' ? String(++this.vaultNonce) : null;
    const done: LandedTx = { ...tx, ok, slot, time: this.clock.now(), nonce };
    this.landed.push(done);
    if (ok) this.onLanded?.(done);
  }
}
